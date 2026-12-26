import { useEffect, useState } from "react";
import { api } from "../../api";
import { claudeCodeKnownOf, noteClaudeCode } from "./linked-agent.ts";

/**
 * 新开一条链接会话时，那台电脑上这个账号能不能用 Claude Code：先用这次运行里记着的，再连一次看现在的。
 * null = 还不知道（找不到这台、连不上、还没探完）
 */
export function useClaudeCodeThere(host: string, fresh: boolean): boolean | null {
  const [known, setKnown] = useState<boolean | null>(() => claudeCodeKnownOf(host));
  useEffect(() => {
    setKnown(claudeCodeKnownOf(host));
    if (!fresh) return;
    let live = true;
    void api.remoteSetup
      .get()
      .then((settings) => {
        const computer = settings.computers.find((each) => each.name === host);
        if (computer === undefined) return;
        return api.remoteSetup.probe({ id: computer.id, automatic: true }).then((probe) => {
          noteClaudeCode(host, probe);
          if (live) setKnown(claudeCodeKnownOf(host));
        });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [host, fresh]);
  return known;
}
