import { Component, createRef } from "react";

/**
 * 卡上的会话换了的那一拍，在 DOM 换掉之前把整张卡（标签耳朵、卡、附页）克隆下来交给翻页动效。
 * React 里只有类组件的 getSnapshotBeforeUpdate 跑在 DOM 改动之前；换会话的入口很多（书脊、侧栏、
 * 新任务、铃铛……），都经过这里，不必逐个入口去抢在 setState 前面拍照。
 *
 * 外层是 display: contents 的壳，不占布局；量的、拍的是它的第一个子元素（CardFrame 的 .card-unit）。
 */
export class TurnBoundary extends Component<{
  turnKey: string;
  /** 换之前拍照：返回克隆卡（不拍就 null）。只在 turnKey 变了的那一拍调 */
  snapshot: (card: HTMLElement) => HTMLElement | null;
  /** 换完（DOM 已是新卡）：ghost 是换之前的那张 */
  onTurn: (turn: { ghost: HTMLElement | null; card: HTMLElement; from: string; to: string }) => void;
  children: React.ReactNode;
}> {
  private readonly shell = createRef<HTMLDivElement>();

  private card(): HTMLElement | null {
    const first = this.shell.current?.firstElementChild;
    return first instanceof HTMLElement ? first : null;
  }

  override getSnapshotBeforeUpdate(previous: Readonly<{ turnKey: string }>): HTMLElement | null {
    if (previous.turnKey === this.props.turnKey) return null;
    const card = this.card();
    return card === null ? null : this.props.snapshot(card);
  }

  override componentDidUpdate(previous: Readonly<{ turnKey: string }>, _state: unknown, ghost: HTMLElement | null): void {
    if (previous.turnKey === this.props.turnKey) return;
    const card = this.card();
    if (card === null) {
      ghost?.remove();
      return;
    }
    this.props.onTurn({ ghost, card, from: previous.turnKey, to: this.props.turnKey });
  }

  override render(): React.ReactNode {
    return (
      <div ref={this.shell} style={{ display: "contents" }}>
        {this.props.children}
      </div>
    );
  }
}
