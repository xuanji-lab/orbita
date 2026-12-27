import type { MeProfile, MeRenameState } from "@shared/me-profile";
import { personNameProblem, type CloudComputer, type PersonNameProblem } from "../../../../shared/remote-setup.ts";

/** 加入一台、在一台上起名时框里先填的：「我」的名字；还没有时用别的哪台上已经起过的 */
export function joinSuggestion(myName: string | null, computers: readonly CloudComputer[], except?: string): string {
  if (myName !== null) return myName;
  return computers.find((computer) => computer.id !== except && computer.me !== null)?.me?.name ?? "";
}

export interface MeRenameWords {
  list: (names: readonly string[]) => string;
  /** 两句之间：中文句号后不空格，英文空一格 */
  between: string;
  taken: (computers: string, name: string) => string;
  waiting: (computers: string) => string;
  failed: (computers: string) => string;
}

/** 全都跟上了说 null；没跟上的按 taken、waiting、failed 各说一句，每句点出是哪几台 */
export function meRenameNote(profile: MeProfile, words: MeRenameWords): string | null {
  const of = (state: MeRenameState): string[] => profile.renames.filter((rename) => rename.state === state).map((rename) => rename.computerName);
  const sentences: string[] = [];
  const taken = of("taken");
  const waiting = of("waiting");
  const failed = of("failed");
  if (taken.length > 0 && profile.name !== null) sentences.push(words.taken(words.list(taken), profile.name));
  if (waiting.length > 0) sentences.push(words.waiting(words.list(waiting)));
  if (failed.length > 0) sentences.push(words.failed(words.list(failed)));
  return sentences.length === 0 ? null : sentences.join(words.between);
}

export type MeNameCommit =
  | { kind: "none" }
  /** 框里放回存着的名字 */
  | { kind: "revert" }
  | { kind: "save"; name: string }
  | { kind: "invalid"; problem: Exclude<PersonNameProblem, "empty"> };

/**
 * 按 Enter、离开名字框时怎么办：没改什么都不做；只差首尾空白就放回存着的；合法才存；
 * 不合法的不存、留在框里让人改（空的那种没有问题文字：离开时放回存着的，Enter 什么都不做）
 */
export function meNameCommitOf(draft: string, saved: string, how: "enter" | "blur"): MeNameCommit {
  const name = draft.trim();
  if (name === saved) return draft === saved ? { kind: "none" } : { kind: "revert" };
  const problem = personNameProblem(draft);
  if (problem === "empty") return how === "blur" ? { kind: "revert" } : { kind: "none" };
  if (problem !== null) return { kind: "invalid", problem };
  return { kind: "save", name };
}
