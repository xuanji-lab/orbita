/**
 * 「互联」这一组工具（read_others、交接、linked_*）注册不注册。能力页上的开关是人的关机键，配没配互联电脑是另一半，缺一不可。
 */

/** 开关对这条会话的工作区开着（聊天按 Home 算），且配了互联电脑 */
export function interconnectToolsOn(switchedOn: boolean, computersSetUp: boolean): boolean {
  return switchedOn && computersSetUp;
}

