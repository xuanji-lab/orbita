/**
 * AbortSignal 的一个小判据：**已被触发**（signal 可缺席，缺席 = 没取消）。
 *
 * 为什么要单独一个函数而不是到处写 `signal?.aborted === true`：同一个作用域里
 * 前后各判一次时，TS 会把第一次判过的 `aborted` 收窄成 `false`，第二次比较就报
 * 「'false | undefined' 与 'true' 没有重叠」——这不是逻辑错，是收窄的副作用。
 * 经一次函数调用取值，收窄不会跨过去；读起来也不用每处都记一遍可缺席。
 */
export function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}
