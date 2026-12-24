/**
 * 互联电脑会话转录里的意见（契约 shared/remote-notes.ts 的 NoteAnchor，纯逻辑在 comments.ts）。
 * RemoteChat（我的会话，主区）与 RemoteReader（队友的会话，右栏）各用一份 useTranscriptComments：
 * - 划选浮条上「写意见」「引用到对话」（只在队友的会话里出）；写意见在那条消息下面打开一个小编辑框；
 * - 每条消息下面挂它的意见（ChatView 的 MessageAnnex 口子）：open 的整条，done 的收成一行灰字、点开看；
 * - 被评的那段原文淡淡地高亮（CSS 自定义高亮，不改 DOM，不碰 ChatView 的渲染）；点意见里的原文滚过去闪一下；
 * - 原文找不回来的意见不丢：输入区上方一行说有几条，点开逐条列出存下的原文；
 * - 写给我的意见在视图里露出来就记成看过（同留言：看见即看过，只记在本机）。
 * 意见与留言一样是纯文本：React 按文字插入，不解析 Markdown / HTML，不抓链接；也不进模型——「交给智能体」只是往输入框里放一段草稿。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TranscriptItem } from "@earendil-works/pi-protocol";
import {
  commentBlockOf,
  noteActionAllowed,
  noteTextProblem,
  NOTE_TEXT_MAX,
  type NoteAction,
  type NoteAnchor,
  type RemoteNote,
  type RemoteNotePostFailure,
} from "@shared/remote-notes";
import type { RemoteSessionSummary, RemoteWorkspace } from "@shared/remote-sessions";
import type { TextQuote } from "@shared/quote";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { isSubmitKey } from "../../shell/composer-keys.ts";
import { relativeTime } from "../../shell/relative-time.ts";
import { useT } from "../../locale.ts";
import { Notice } from "../chat/ChatView";
import { MessageAnnexContext, SelectionActionsContext, revealMessage, type SelectionActions } from "../chat/transcript-extras.tsx";
import {
  anchorOf,
  agentDraft,
  commentBlockText,
  findPassage,
  openForMe,
  passagePreview,
  placeComments,
  placeOf,
  quoteSessionOf,
  splitByState,
  type PlacedComments,
} from "./comments.ts";
import { notePersonName } from "./remote-notes.ts";
import "../settings/providers-view.css";
import "./comments.css";

/** 一条互联电脑会话的意见要的背景（App 按快照拼好交进来） */
export interface CommentsBinding {
  workspace: RemoteWorkspace;
  /** 快照里的这条会话 */
  session: RemoteSessionSummary;
  /**
   * 「引用到对话」：主区此刻收得下就是 add，收不下就是一句为什么；null = 不出这一键也不出「写意见」（我自己的会话在主区）
   */
  toConversation: { add: (quote: TextQuote) => void } | { why: string } | null;
  /** 从「留言」页签点开一条意见：滚到它的原文、闪一下（token 每次点都换） */
  focus: { noteId: string; token: number } | null;
}

interface Editing {
  anchor: NoteAnchor;
  entryKey: string;
}

/** 画在页面上的意见高亮：每个视图一份，合起来交给 CSS.highlights（主区与右栏可能同时各有一份） */
const painted = new Map<symbol, Range[]>();

function repaint(): void {
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return;
  const ranges = [...painted.values()].flat();
  if (ranges.length === 0) CSS.highlights.delete("orbita-comment");
  else CSS.highlights.set("orbita-comment", new Highlight(...ranges));
}

/** 这条意见的原文此刻在页面上的位置：在它那条消息的各个块里按前后文挑最像的一处；没挂载（虚拟化收起了）是 null */
function rangeOf(host: HTMLElement, messageId: string, anchor: NoteAnchor): Range | null {
  let best: { range: Range; score: number } | null = null;
  for (const block of host.querySelectorAll<HTMLElement>(`[data-quote-id="${CSS.escape(messageId)}"]`)) {
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) nodes.push(node as Text);
    const hit = findPassage(
      nodes.map((node) => node.data),
      anchor,
    );
    const start = hit === null ? undefined : nodes[hit.start.node];
    const end = hit === null ? undefined : nodes[hit.end.node];
    if (hit === null || start === undefined || end === undefined || (best !== null && best.score >= hit.score)) continue;
    const range = document.createRange();
    range.setStart(start, hit.start.offset);
    range.setEnd(end, hit.end.offset);
    best = { range, score: hit.score };
  }
  return best?.range ?? null;
}

/** 滚到这段原文（落在转录区顶部偏下一点，不压在输入区后面）并闪一下，同跳回被引用的原文 */
function flash(range: Range, behavior: ScrollBehavior): void {
  const anchorNode = range.startContainer.parentElement;
  const container = anchorNode?.closest<HTMLElement>(".scroll") ?? null;
  const rect = range.getBoundingClientRect();
  if (container !== null) {
    const top = container.scrollTop + rect.top - container.getBoundingClientRect().top - 48;
    container.scrollTo({ top: Math.max(0, top), behavior });
  } else anchorNode?.scrollIntoView({ block: "center", behavior });
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return;
  CSS.highlights.set("orbita-quote", new Highlight(range));
  window.setTimeout(() => CSS.highlights.delete("orbita-quote"), 2400);
}

export function useTranscriptComments(args: {
  binding: CommentsBinding | null;
  transcript: readonly TranscriptItem[];
  /** 我自己的会话（主区）：「交给智能体」把草稿放进这条会话的输入框；null = 不出这一键 */
  onHandToAgent: ((draft: string) => void) | null;
}): { wrap: (node: React.ReactNode) => React.ReactNode; notices: React.ReactNode } {
  const t = useT();
  const { binding, transcript } = args;
  const workspace = binding?.workspace ?? null;
  const session = binding?.session ?? null;
  const me = workspace?.me ?? null;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [openDone, setOpenDone] = useState<ReadonlySet<string>>(new Set());
  const [lostOpen, setLostOpen] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  const placed = useMemo<PlacedComments>(
    () =>
      workspace === null || session === null
        ? { byEntry: new Map(), places: new Map(), lost: [] }
        : placeComments(transcript, workspace.notes.items, session.id),
    [transcript, workspace, session],
  );
  const placedRef = useRef(placed);
  placedRef.current = placed;

  // 转录的 DOM 会变（流式、展开、虚拟化挂载），高亮的范围得跟着重算
  useEffect(() => {
    const host = hostRef.current;
    if (host === null) return undefined;
    const key = Symbol("comments");
    let frame = 0;
    const compute = (): void => {
      frame = 0;
      const ranges: Range[] = [];
      for (const [noteId, place] of placedRef.current.places) {
        const note = workspace?.notes.items.find((item) => item.id === noteId);
        if (note?.anchor === undefined) continue;
        const range = rangeOf(host, place.messageId, note.anchor);
        if (range !== null) ranges.push(range);
      }
      painted.set(key, ranges);
      repaint();
    };
    const schedule = (): void => {
      if (frame === 0) frame = requestAnimationFrame(compute);
    };
    schedule();
    const observer = new MutationObserver(schedule);
    observer.observe(host, { subtree: true, childList: true, characterData: true });
    return () => {
      observer.disconnect();
      if (frame !== 0) cancelAnimationFrame(frame);
      painted.delete(key);
      repaint();
    };
  }, [placed, workspace]);

  const jump = useCallback((note: RemoteNote, behavior: ScrollBehavior = "smooth"): boolean => {
    const host = hostRef.current;
    const place = placedRef.current.places.get(note.id);
    if (host === null || place === undefined || note.anchor === undefined) return false;
    const anchor = note.anchor;
    const range = rangeOf(host, place.messageId, anchor);
    if (range !== null) {
      flash(range, behavior);
      return true;
    }
    if (host.querySelector(`[data-quote-id="${CSS.escape(place.messageId)}"]`) !== null) return false;
    revealMessage(place.messageId, () => {
      const revealed = rangeOf(host, place.messageId, anchor);
      if (revealed !== null) flash(revealed, "auto");
    });
    return true;
  }, []);

  // 从「留言」页签点开：等转录读到那一轮、原文挂上页面再滚，只滚一次；收着的已完成那摞先展开
  const focusApplied = useRef(0);
  const focus = binding?.focus ?? null;
  useEffect(() => {
    if (focus === null || focus.token === focusApplied.current || workspace === null) return undefined;
    const note = workspace.notes.items.find((item) => item.id === focus.noteId);
    if (note === undefined) return undefined;
    if (placed.lost.some((item) => item.id === note.id)) {
      focusApplied.current = focus.token;
      setLostOpen(true);
      return undefined;
    }
    const place = placed.places.get(note.id);
    if (place === undefined) return undefined;
    if (note.state === "done" && !openDone.has(place.entryKey)) {
      setOpenDone((current) => new Set([...current, place.entryKey]));
      return undefined;
    }
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        if (jump(note, "auto")) focusApplied.current = focus.token;
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [focus, placed, workspace, openDone, jump, transcript]);

  const pendingSeen = useRef(new Set<string>());
  const seenTimer = useRef<number | undefined>(undefined);
  const markSeen = useCallback(
    (noteId: string) => {
      if (workspace === null) return;
      pendingSeen.current.add(noteId);
      window.clearTimeout(seenTimer.current);
      seenTimer.current = window.setTimeout(() => {
        const noteIds = [...pendingSeen.current];
        pendingSeen.current.clear();
        if (noteIds.length > 0) void api.remote.markNotesSeen({ host: workspace.host, workspaceId: workspace.id, noteIds }).catch(() => undefined);
      }, 300);
    },
    [workspace],
  );
  useEffect(() => () => window.clearTimeout(seenTimer.current), []);

  const update = useCallback(
    (note: RemoteNote, action: NoteAction) => {
      if (workspace === null) return;
      setProblem(null);
      void api.remote
        .updateNote({ host: workspace.host, workspaceId: workspace.id, noteId: note.id, action })
        .then((result) => {
          if (!result.ok) setProblem(t.notes.updateFailed[result.failure](workspace.host));
        })
        .catch((cause: unknown) => setProblem(cause instanceof Error ? cause.message : String(cause)));
    },
    [workspace, t],
  );

  const block = workspace === null || session === null ? null : commentBlockOf(workspace, session);
  const toConversation = binding?.toConversation ?? null;
  const actions = useMemo<SelectionActions | null>(() => {
    if (workspace === null || session === null || toConversation === null) return null;
    return {
      comment: {
        disabledWhy: block === null ? null : commentBlockText(block, workspace.host, t),
        run: (quote) => {
          const anchor = anchorOf(quote, quote.context ?? { before: "", after: "" });
          if (anchor === null) return;
          const entryKey = placeOf(transcript, anchor)?.entryKey ?? fallbackEntry(transcript, quote.messageId);
          setProblem(null);
          setEditing({ anchor, entryKey });
        },
      },
      toConversation: {
        disabledWhy: "why" in toConversation ? toConversation.why : null,
        run: (quote) => {
          if (!("add" in toConversation)) return;
          const { context: _context, ...rest } = quote;
          toConversation.add({ ...rest, session: quoteSessionOf(workspace, session) });
        },
      },
    };
  }, [workspace, session, toConversation, block, transcript, t]);

  const owner = session?.author ?? null;
  const annex = useCallback(
    (entryKey: string): React.ReactNode => {
      if (workspace === null || session === null || me === null) return null;
      const notes = placed.byEntry.get(entryKey) ?? [];
      const editor = editing !== null && editing.entryKey === entryKey ? editing : null;
      if (notes.length === 0 && editor === null) return null;
      const { open, done } = splitByState(notes);
      const doneShown = openDone.has(entryKey);
      return (
        <div className="comment-thread" data-entry={entryKey}>
          {open.map((note) => (
            <CommentItem
              key={note.id}
              note={note}
              me={me}
              onJump={() => jump(note)}
              onUpdate={update}
              onSeen={openForMe(note, me) && !note.seen ? markSeen : null}
              onHand={args.onHandToAgent === null || !openForMe(note, me) ? null : (draft) => args.onHandToAgent?.(draft)}
            />
          ))}
          {done.length > 0 && (
            <button
              type="button"
              className="comment-done-fold"
              aria-expanded={doneShown}
              onClick={() =>
                setOpenDone((current) => {
                  const next = new Set(current);
                  if (next.has(entryKey)) next.delete(entryKey);
                  else next.add(entryKey);
                  return next;
                })
              }
            >
              <Icon name={doneShown ? "chevron-down" : "chevron-right"} size={12} strokeWidth={2} />
              {t.comments.doneFold(done.length)}
            </button>
          )}
          {doneShown &&
            done.map((note) => (
              <CommentItem key={note.id} note={note} me={me} onJump={() => jump(note)} onUpdate={update} onSeen={null} onHand={null} />
            ))}
          {editor !== null && owner !== null && (
            <CommentEditor
              workspace={workspace}
              sessionId={session.id}
              owner={owner.id}
              anchor={editor.anchor}
              onClose={() => setEditing(null)}
            />
          )}
        </div>
      );
    },
    [workspace, session, me, placed, editing, openDone, jump, update, markSeen, args.onHandToAgent, owner, t],
  );

  const lost = placed.lost;
  const notices =
    workspace === null || me === null ? null : (
      <>
        {problem !== null && <Notice tone="bad">{problem}</Notice>}
        {lost.length > 0 && (
          <Notice icon="message-square-dashed" exit={{ label: lostOpen ? t.comments.lostHide : t.comments.lostShow, onClick: () => setLostOpen((v) => !v) }}>
            {t.comments.lost(lost.length)}
          </Notice>
        )}
        {lost.length > 0 && lostOpen && (
          <div className="comment-lost" data-comments-lost>
            {lost.map((note) => (
              <CommentItem
                key={note.id}
                note={note}
                me={me}
                onJump={null}
                onUpdate={update}
                onSeen={openForMe(note, me) && !note.seen ? markSeen : null}
                onHand={args.onHandToAgent === null || !openForMe(note, me) ? null : (draft) => args.onHandToAgent?.(draft)}
              />
            ))}
          </div>
        )}
      </>
    );

  const wrap = (node: React.ReactNode): React.ReactNode =>
    binding === null ? (
      node
    ) : (
      <div ref={hostRef} style={{ display: "contents" }}>
        <SelectionActionsContext.Provider value={actions}>
          <MessageAnnexContext.Provider value={annex}>{node}</MessageAnnexContext.Provider>
        </SelectionActionsContext.Provider>
      </div>
    );
  return { wrap, notices };
}

/** 锚在转录里定不了位（渲染后的字与记录对不上）时编辑框放哪：用户消息就是它，助手消息放在它最后一个文本块下面 */
function fallbackEntry(transcript: readonly TranscriptItem[], messageId: string): string {
  const item = transcript.find((entry) => entry.id === messageId);
  if (item === undefined || item.role !== "assistant") return messageId;
  let last = 0;
  item.content.forEach((block, index) => {
    if (block.type === "text") last = index;
  });
  return `${messageId}:${last}`;
}

/** 一条意见：谁 · 多久前；原文（点了滚过去）；正文；动作按 noteActionAllowed 出 */
function CommentItem(props: {
  note: RemoteNote;
  me: string;
  /** null = 原文不在页面上（找不回来的那几条），不可点 */
  onJump: (() => void) | null;
  onUpdate: (note: RemoteNote, action: NoteAction) => void;
  /** 写给我、还没看过的：露出来时调它 */
  onSeen: ((noteId: string) => void) | null;
  /** 「交给智能体」：只在我自己的会话里、写给我的 open 意见上出 */
  onHand: ((draft: string) => void) | null;
}) {
  const t = useT();
  const { note, me } = props;
  const [retractArmed, setRetractArmed] = useState(false);
  const ref = useRef<HTMLElement | null>(null);
  const { onSeen } = props;
  useEffect(() => {
    const element = ref.current;
    if (onSeen === null || element === null) return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onSeen(note.id);
          observer.disconnect();
        }
      },
      { threshold: 0.6 },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [onSeen, note.id]);
  const can = (action: NoteAction): boolean => noteActionAllowed(note, me, action);
  const author = notePersonName(note.from, me, t);
  const passage = note.anchor?.text ?? "";
  return (
    <article ref={ref} className="comment" data-state={note.state} data-note-id={note.id}>
      <div className="comment-head" title={t.time.dateTime(note.at)}>
        <Icon name="message-square" size={12} strokeWidth={1.8} />
        <span className="comment-who">{t.comments.who(author, relativeTime(note.at, t))}</span>
      </div>
      {props.onJump === null ? (
        <p className="comment-quote">{t.comments.noteQuote(passagePreview(passage))}</p>
      ) : (
        <button type="button" className="comment-quote" title={t.comments.jumpTitle} onClick={props.onJump}>
          {t.comments.noteQuote(passagePreview(passage))}
        </button>
      )}
      <p className="comment-text">{note.text}</p>
      {note.state === "done" && note.doneBy !== null && note.doneAt !== null && (
        <p className="comment-done-by">
          <Icon name="check" size={12} strokeWidth={2} />
          {t.notes.doneBy(notePersonName(note.doneBy, me, t), relativeTime(note.doneAt, t))}
        </p>
      )}
      <div className="comment-acts">
        {props.onHand !== null && note.state === "open" && (
          <button type="button" className="pv-btn sm" title={t.comments.handToAgentTip} onClick={() => props.onHand?.(agentDraft(note, author, t))}>
            <Icon name="arrow-right" size={13} strokeWidth={1.8} />
            {t.comments.handToAgent}
          </button>
        )}
        {note.state === "open" && can("done") && (
          <button type="button" className="pv-btn sm" onClick={() => props.onUpdate(note, "done")}>
            <Icon name="check" size={13} strokeWidth={2} />
            {t.notes.markDone}
          </button>
        )}
        {note.state === "done" && can("reopen") && (
          <button type="button" className="pv-btn sm" onClick={() => props.onUpdate(note, "reopen")}>
            <Icon name="rotate-ccw" size={13} strokeWidth={1.8} />
            {t.notes.reopen}
          </button>
        )}
        {can("retract") && (
          <button
            type="button"
            className={retractArmed ? "pv-btn sm danger" : "pv-btn sm"}
            title={t.notes.retractTip}
            onMouseLeave={() => setRetractArmed(false)}
            onBlur={() => setRetractArmed(false)}
            onClick={() => {
              if (!retractArmed) setRetractArmed(true);
              else props.onUpdate(note, "retract");
            }}
          >
            <Icon name="undo-2" size={13} strokeWidth={1.8} />
            {retractArmed ? t.notes.retractConfirm : t.notes.retract}
          </button>
        )}
      </div>
    </article>
  );
}

/** 写一条意见：那段原文（长了截短）、输入框。Enter 发送（输入法确认候选词的 Enter 不算）、Shift+Enter 换行、Esc 关掉不留 */
function CommentEditor(props: { workspace: RemoteWorkspace; sessionId: string; owner: string; anchor: NoteAnchor; onClose: () => void }) {
  const t = useT();
  const { workspace } = props;
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<RemoteNotePostFailure | null>(null);
  const ref = useRef<HTMLTextAreaElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.scrollIntoView({ block: "nearest" });
  }, []);
  const problem = noteTextProblem(text);
  const over = [...text.trim()].length - NOTE_TEXT_MAX;
  const send = (): void => {
    if (problem !== null || sending) return;
    setSending(true);
    setFailure(null);
    void api.remote
      .postNote({ host: workspace.host, workspaceId: workspace.id, to: props.owner, text: text.trim(), about: props.sessionId, anchor: props.anchor })
      .then((result) => {
        if (result.ok) props.onClose();
        else setFailure(result.failure);
      })
      .catch(() => setFailure("offline"))
      .finally(() => setSending(false));
  };
  return (
    <div className="comment-editor" data-comment-editor>
      <p className="comment-quote">{t.comments.noteQuote(passagePreview(props.anchor.text, 60))}</p>
      <textarea
        ref={ref}
        className="pv-input comment-editor-text"
        value={text}
        rows={2}
        placeholder={t.comments.placeholder}
        aria-invalid={problem === "too-long" || problem === "bad-char" || undefined}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            event.preventDefault();
            props.onClose();
            return;
          }
          if (isSubmitKey({ key: event.key, shiftKey: event.shiftKey, isComposing: event.nativeEvent.isComposing, keyCode: event.keyCode })) {
            event.preventDefault();
            send();
          }
        }}
      />
      {failure !== null && <Notice tone="bad">{t.comments.postFailed[failure](workspace.host)}</Notice>}
      <div className="comment-editor-row">
        <span className="comment-editor-hint">{t.comments.visibility(workspace.host)}</span>
        {problem === "too-long" && <span className="comment-editor-bad">{t.notes.tooLong(over)}</span>}
        {problem === "bad-char" && <span className="comment-editor-bad">{t.notes.badChar}</span>}
        <button type="button" className="pv-btn sm" onClick={props.onClose}>
          {t.comments.cancel}
        </button>
        <button type="button" className="pv-btn sm accent" disabled={problem !== null || sending} onClick={send}>
          {sending ? t.comments.sending : t.comments.send}
        </button>
      </div>
      <p className="comment-editor-hint">{t.comments.hint}</p>
    </div>
  );
}
