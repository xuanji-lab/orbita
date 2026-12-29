import { api } from "../../api";

/** 人点开设置 › 互联、展开侧栏的互联、打开工作区的共享菜单时：主进程本机重读一次 remote.json 读不读得出来，变了就推一份新快照 */
export function recheckRemoteConfig(): void {
  void api.remote.list().catch(() => undefined);
}
