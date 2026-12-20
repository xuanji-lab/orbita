/**
 * 保存闸门的判定 —— 纯函数（无 React、无引擎、无 IPC），`node --test` 直接可测。
 *
 * 为什么把它单独拿出来：压缩两条曾经出过人命的路径，它们都不在「正常保存」上，而在
 * 「保存失败之后再来一次」上：
 *
 * 1. **冲突之后**。引擎的 `save()` 先把基线提交、再把字节交给宿主去写；磁盘上一比对，
 *    冲突，一个字节都没落。这时引擎已经认为自己是干净的——如果只看它，
 *    点「关掉」提示条后再存一次 / 切走，就会把「未保存」静默清成「未改动」，
 *    改动永久消失。所以冲突必须优先于「引擎说干净」。
 * 2. **写盘失败之后**。同一件事：基线已提交，`hasPendingChanges()` 回 false。
 *    `lastWriteOk = false` 时那句「撤销回到磁盘上的那一份」不可信，只能继续尝试写盘，
 *    绝不清干净。
 *
 * 反过来说：真正写盘成功之后由调用方把 pending / dirty / lastWriteOk 一起改回，
 * 这个函数只做「这一次尝试该走哪条路」的决定。
 */
export interface SaveGateInput {
  /** 还有没有没落盘的东西（用户一改就置位；只有写盘成功 / 确认撤销回同一份才清） */
  hasUnsaved: boolean;
  /** 磁盘已变且尚未解决。**「关掉」提示条不改变它**——提示收起不等于冲突消失 */
  conflict: boolean;
  /** 页数超过上限：整份只读，不写盘 */
  oversize: boolean;
  /** 上一次写盘是否成功：引擎说「干净」能不能信 */
  lastWriteOk: boolean;
  /** 引擎自己报的 `hasPendingChanges()`（迟到，且写盘失败后会误报干净） */
  enginePending: boolean;
}

export type SaveGateDecision =
  /** 没有待存改动：直接当成功，不动任何标志 */
  | { kind: "nothing" }
  /** 磁盘变了还没解决：不写盘，把提示挂回去，未保存状态原样留着 */
  | { kind: "blocked-conflict" }
  /** 只读文档（页数超限）：不写盘 */
  | { kind: "blocked-oversize" }
  /** 用户撤销回到磁盘上的那一份：上一次写盘确实成功，才可以清干净 */
  | { kind: "clear-clean" }
  /** 正常序列化 + 写盘 */
  | { kind: "write" };

export function decideSave(input: SaveGateInput): SaveGateDecision {
  if (!input.hasUnsaved) return { kind: "nothing" };
  if (input.conflict) return { kind: "blocked-conflict" };
  if (input.oversize) return { kind: "blocked-oversize" };
  // 「引擎说干净」只有在上一次真的写成功时才能信（见文件顶注释）
  if (input.lastWriteOk && !input.enginePending) return { kind: "clear-clean" };
  return { kind: "write" };
}
