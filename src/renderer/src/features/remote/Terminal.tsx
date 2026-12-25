/**
 * 连接终端：加一台、坏了的那一次检查、量线路共用。读屏当作一段记录（log）念；减少动效时整行出现，光标不闪。
 */
import { useRef, type CSSProperties } from "react";
import { useT } from "../../locale.ts";
import { cellText, type TermLine } from "./terminal.ts";
import "./terminal.css";

function LineBody(props: { line: TermLine; typing: boolean }) {
  const rows = useT().cloud.rows;
  const unit = useT().cloud.line.unit;
  const { line } = props;
  if (line.kind === "command") {
    return (
      <>
        <span className="term-dim">$ </span>
        <span className="term-cmd" data-typing={props.typing || undefined}>
          {line.text}
        </span>
      </>
    );
  }
  if (line.kind === "words") return <span className={line.bad ? "term-bad" : "term-dim"}>{line.text}</span>;
  if (line.kind === "link") return <span className={line.ok ? undefined : "term-bad"}>{line.text}</span>;
  if (line.kind === "note") return <>{`> ${line.text}`}</>;
  const shown = line.cells.filter((cell) => cell !== undefined);
  return (
    <>
      {line.cells.map((cell) => cellText(cell, rows)).join("")}
      {shown.length === line.cells.length && <span className="term-dim">{`  ${unit}`}</span>}
      {line.word !== null && `  ${line.word}`}
    </>
  );
}

export function Terminal(props: { lines: readonly TermLine[]; working: boolean }) {
  const label = useT().cloud.rows.terminal;
  /** 打开时已经在的几行整行出现；之后才来的命令一个字一个字打出来 */
  const atMount = useRef<number | null>(null);
  atMount.current ??= props.lines.length;
  const firstNew = atMount.current;
  return (
    <div className="term" role="log" aria-label={label} aria-busy={props.working} tabIndex={0} data-working={props.working || undefined}>
      {props.lines.map((line, index) => (
        <div
          key={index}
          className="term-line"
          data-kind={line.kind}
          data-bad={(line.kind === "link" && !line.ok) || undefined}
          style={line.kind === "command" ? ({ "--term-chars": line.text.length } as CSSProperties) : undefined}
        >
          <LineBody line={line} typing={line.kind === "command" && index >= firstNew} />
          {props.working && index === props.lines.length - 1 && <span className="term-cursor" aria-hidden="true" />}
        </div>
      ))}
    </div>
  );
}
