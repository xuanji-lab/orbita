/**
 * 外部改动事件 → 界面冲突态的判定（DocxView 用；纯函数，node --test 直接测）。
 *
 * 两道去重都收在这里：
 * 1. 事件是不是这份文档的（Windows 分隔符 / 盘符大小写可能不同形，用 `sameDocxPath`）；
 * 2. 事件里的 hash 是不是 renderer 自己手里这一份。Orbita 刚保存完时，watcher 的事件可能
 *    比保存回执先到；主进程已经用 `acknowledge` 回填过基线，这里再按自己的 hash 挡一次。
 *
 * 「太大」那条事件没有 hash（主进程没读字节，见 `DocxChangedEvent.tooLarge`），所以
 * 它不能走 hash 比对，必须单独认出来：它不是 corrupt，也不能被当成「没有变化」。
 *
 * `restored` 是 P0-5 的另一半：盘上先被换成 60 MB、又换回**与打开时完全相同的内容**时，
 * watcher 这一轮没有基线可对（「太大」期间它已置空），于是会报一条 hash == 手里这一份的
 * 事件。它不是自己保存的回声（这里没在保存），而是「盘上又回到了我这一份」——界面据此
 * 只收掉 too-large 那条提示并解阻塞（changed / corrupt 不是一次内容回声能证明解决的）。
 *
 * 文字不在这里拼：界面按 `kind` 从 messages 表取句子。
 */
import { sameDocxPath, type DocxChangedEvent, type DocxInvalidReason } from "../../../../shared/docx.ts";

export type DocxExternalConflict =
  /** `hash` 是外部版本的 hash：用户明确选「保留我的版本」时拿它当 expectedHash */
  | { kind: "changed"; hash: string }
  | { kind: "missing" }
  /** 外部把它换成了打不开的包（密码 / 不是 zip / 缺正文） */
  | { kind: "corrupt"; reason: DocxInvalidReason; hash: string }
  /** 外部换成了一份超过上限的文件：没读字节，只知道大小，保存被挡住 */
  | { kind: "too-large"; size: number };

/** 一次事件要告诉界面的东西：一条冲突，或「盘上已经回到我这一份」 */
type DocxExternalOutcome = DocxExternalConflict | { kind: "restored" };

export function externalConflictFor(
  currentHash: string,
  path: string,
  event: DocxChangedEvent,
): DocxExternalOutcome | null {
  if (!sameDocxPath(event.path, path)) return null;
  if (event.kind === "missing") return { kind: "missing" };
  if (event.tooLarge !== null) return { kind: "too-large", size: event.tooLarge };
  if (event.hash === null) return null;
  if (event.hash === currentHash) return { kind: "restored" };
  if (event.invalid !== null) return { kind: "corrupt", reason: event.invalid, hash: event.hash };
  return { kind: "changed", hash: event.hash };
}

/**
 * 「保留我的版本并覆盖」对哪几种冲突成立，以及拿什么当下一次的 expectedHash。
 *
 * - 只有 changed / corrupt 有外部版本的 hash 可以当基线；
 * - missing 没有可覆盖的基线（不承诺重建），too-large 没读字节（没有 hash）；
 * - 手里没有待存改动时没有「我的版本」可保留——返回 null，界面改给「重新读盘」。
 *
 * 返回的 hash 只用于**这一次**保存（见 DocxView 的 forcedHashRef）：写成常驻基线会
 * 让之后的保存以一份从来没写过的内容为基准。
 */
export function overwriteExpectedHash(conflict: DocxExternalConflict, dirty: boolean): string | null {
  if (!dirty) return null;
  return conflict.kind === "changed" || conflict.kind === "corrupt" ? conflict.hash : null;
}
