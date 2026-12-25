import { Icon, type IconName } from "../../shell/Icon";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import type { ShareChoice, ShareScopeLine } from "./share-scope.ts";

function sentence(line: ShareScopeLine, t: Messages): string {
  const title = line.title === "" ? t.common.newTask : line.title;
  switch (line.verdict) {
    case "opens":
      return line.choice === "name" ? t.shareScope.nameOnly(title) : t.shareScope.opens(title);
    case "kept-local":
      return line.choice === "open" ? t.shareScope.keptLocalOpens(title) : t.shareScope.keptLocal(title);
    case "already":
      return t.shareScope.already(title);
    case "elsewhere":
      return t.shareScope.elsewhere(title);
    case "unavailable":
      return t.shareScope.unavailable(title);
  }
}

function iconOf(line: ShareScopeLine): IconName {
  if (line.verdict === "elsewhere") return "server";
  if (line.share === "open") return "users";
  return line.verdict === "kept-local" ? "lock" : "eye-off";
}

/** 可选的那一行上的那颗键：会开 → 只给名字；只给名字 → 改回 / 特意打开 */
function toggleOf(line: ShareScopeLine, t: Messages): { label: string; next: ShareChoice } | null {
  if (line.choice === null) return null;
  if (line.choice === "open") return { label: t.shareScope.giveNameOnly, next: "name" };
  return { label: line.verdict === "kept-local" ? t.shareScope.openAnyway : t.shareScope.letOpen, next: "open" };
}

/**
 * 输入框上方的几行：每条引用发出去之后同伴能不能打开，可选的那条带一颗键。只在正在写的会话共享着、草稿里有引用时出现
 */
export function ShareScopeStrip(props: { lines: readonly ShareScopeLine[]; onChoose: (key: string, choice: ShareChoice) => void }) {
  const t = useT();
  if (props.lines.length === 0) return null;
  return (
    <div className="share-scope" role="group" aria-label={t.shareScope.label} data-share-scope>
      {props.lines.map((line) => {
        const toggle = toggleOf(line, t);
        return (
          <div key={line.key} className="share-scope-line" data-verdict={line.verdict} data-share={line.share}>
            <Icon name={iconOf(line)} size={12} strokeWidth={1.8} className="share-scope-icon" />
            <span className="share-scope-text">{sentence(line, t)}</span>
            {toggle !== null && (
              <button type="button" className="notice-exit share-scope-toggle" onClick={() => props.onChoose(line.key, toggle.next)}>
                {toggle.label}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
