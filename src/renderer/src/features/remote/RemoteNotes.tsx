/**
 * 共享工作区的留言视图（主对话区，2026-12-19）。契约与规矩在 shared/remote-notes.ts。
 *
 * - 分节（remote-notes.ts 的 noteSections）：给我的 → 给所有人的 → 我写的 → 别人之间的，只放 open 的；
 *   已完成的单独一节、默认收着。about 过滤（从我那条会话里的小标记进来）只看关于那条会话的。
 * - 每条：谁写给谁、多久前、正文（纯文本，保留换行，不解析 Markdown / HTML，链接不抓取）、关于哪条会话（点开它，
 *   不是我的就只读打开）、动作（标完成 / 重新打开 / 撤回 / 从这条开个任务），按 noteActionAllowed 出。
 * - 打开即把看得见的记成看过（只记在本机）。
 * - 底部写留言：收件人（这台互联电脑名册里的人 + 所有人）、正文、发送。下面一句说清谁读得到——不暗示私密。
 *   连不上：草稿留着、说一句。没有通知。
 *
 * 视觉沿用远程视图的那一套：提示行（Notice）、空态（PanelEmpty）、按钮与输入框（providers-view.css 的 pv-*），
 * 不另造卡片——一条留言是一段带发丝分隔的文字。
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { NOTE_TEXT_MAX, noteActionAllowed, noteTextProblem, type NoteAction, type RemoteNote, type RemoteNotePostFailure } from "@shared/remote-notes";
import type { RemoteWorkspace } from "@shared/remote-sessions";
import { api } from "../../api";
import { Icon } from "../../shell/Icon";
import { isFieldSubmitKey } from "../../shell/composer-keys.ts";
import { Menu } from "../../shell/Menu";
import { PanelEmpty } from "../../shell/PanelEmpty";
import { relativeTime } from "../../shell/relative-time.ts";
import { useT } from "../../locale.ts";
import type { Messages } from "../../messages-en.ts";
import { Notice } from "../chat/ChatView";
import { SelectButton } from "../settings/SettingControls";
import { remoteChatTarget, type RemoteChatTarget } from "./remote-chat.ts";
import { passagePreview } from "./comments.ts";
import { noteAboutOf, noteSections, notePersonName, notesToMarkSeen, noteTaskDraft, type LocalSessionRef, type NoteSectionKey } from "./remote-notes.ts";
import "../settings/providers-view.css";
import "./notes.css";

/** 主对话区开着的留言视图 */
export interface RemoteNotesTarget {
  host: string;
  workspaceId: string;
  /** 只看关于这条会话的；null = 全部 */
  about: string | null;
  /** 带着收件人 / 关于哪条打开写留言（「给他留言」进来的）；null = 不预填 */
  compose: { to: string; about: string | null } | null;
  /** 每次从外面打开都换一个：同一个视图里再点「给他留言」也要把预填换上 */
  nonce: number;
}

type Problem = { kind: "post"; failure: RemoteNotePostFailure } | { kind: "update"; text: string; noName: boolean };

export function RemoteNotes(props: {
  target: RemoteNotesTarget;
  /** 快照里的这个共享工作区；不在了（被移除 / 还没读到）是 null */
  workspace: RemoteWorkspace | null;
  fixture: boolean;
  /**
   * 留言页签此刻显示着。同伴页两个页签都挂着（切页签不丢草稿与滚动位置），只有显示着才记看过
   */
  shown: boolean;
  onFilter: (about: string | null) => void;
  onOpenChat: (target: RemoteChatTarget) => void;
  /**
   * 本机的会话（含归档的）：留言关于我从这台电脑共享上去的会话时，快照里按规矩没有它，
   * 到这里按 id 找标题；点开打开那条本地任务
   */
  localSessions: readonly LocalSessionRef[];
  onOpenLocal: (sessionId: string) => void;
  onOpenCloudSettings: () => void;
}) {
  const t = useT();
  const { workspace, target } = props;
  const me = workspace?.me ?? null;
  const [doneOpen, setDoneOpen] = useState(false);
  const [problem, setProblem] = useState<Problem | null>(null);

  const sections = useMemo(
    () => (workspace === null || me === null ? [] : noteSections(workspace.notes.items, me, target.about)),
    [workspace, me, target.about],
  );

  // 显示出来即把看得见的记成看过（已完成的收着时不算看见；同伴页停在「会话」页签时一条都不算）；
  // 只记在本机，主进程推一份盖好看过的快照回来
  const unseen = notesToMarkSeen(props.shown, sections, doneOpen);
  const unseenKey = unseen.join(",");
  useEffect(() => {
    if (workspace === null || unseen.length === 0) return;
    void api.remote.markNotesSeen({ host: workspace.host, workspaceId: workspace.id, noteIds: unseen }).catch(() => undefined);
    // unseenKey 足以代表 unseen
  }, [unseenKey, workspace?.host, workspace?.id]);

  if (workspace === null) {
    return (
      <div className="notes-view">
        <div className="notes-scroll">
          <div className="notes-col">
            <PanelEmpty icon="message-square-dashed">{t.notes.aboutGone}</PanelEmpty>
          </div>
        </div>
      </div>
    );
  }

  const sessionTitle = (id: string): string | null => noteAboutOf(id, workspace.sessions, props.localSessions)?.session.title ?? null;
  const openSession = (id: string, note?: RemoteNote): void => {
    const about = noteAboutOf(id, workspace.sessions, props.localSessions);
    const focus = note?.anchor === undefined ? {} : { focus: { kind: "note" as const, noteId: note.id, token: Date.now() } };
    if (about?.kind === "cloud") props.onOpenChat({ ...remoteChatTarget(workspace, props.fixture, about.session), ...focus });
    else if (about?.kind === "local") props.onOpenLocal(about.session.id);
  };
  const startTask = (note: RemoteNote): void =>
    props.onOpenChat(remoteChatTarget(workspace, props.fixture, null, noteTaskDraft(note, note.about === null ? null : sessionTitle(note.about), t)));
  const update = (note: RemoteNote, action: NoteAction): void => {
    setProblem(null);
    void api.remote
      .updateNote({ host: workspace.host, workspaceId: workspace.id, noteId: note.id, action })
      .then((result) => {
        if (!result.ok) setProblem({ kind: "update", text: t.notes.updateFailed[result.failure](workspace.host), noName: result.failure === "no-name" });
      })
      .catch((cause: unknown) => setProblem({ kind: "update", text: cause instanceof Error ? cause.message : String(cause), noName: false }));
  };

  const filterTitle = target.about === null ? null : (sessionTitle(target.about) ?? t.notes.aboutGone);
  const total = sections.reduce((n, section) => n + section.notes.length, 0);
  return (
    <div className="notes-view">
      <div className="notes-scroll">
        <div className="notes-col">
          {filterTitle !== null && (
            <Notice icon="list-filter" exit={{ label: t.notes.showAll, onClick: () => props.onFilter(null) }}>
              {t.notes.aboutFilter(filterTitle)}
            </Notice>
          )}
          {me === null ? (
            <PanelEmpty icon="user" exit={{ label: t.notes.chooseName, onClick: props.onOpenCloudSettings }}>
              {t.remote.needName(workspace.host)}
            </PanelEmpty>
          ) : total === 0 ? (
            <PanelEmpty icon="message-square-dashed" hint={target.about === null ? t.notes.emptyHint : undefined}>
              {target.about === null ? t.notes.empty : t.notes.aboutFilterEmpty}
            </PanelEmpty>
          ) : (
            sections.map((section) => (
              <section key={section.key} className="notes-section" data-section={section.key}>
                {section.key === "done" ? (
                  <button type="button" className="notes-section-label notes-section-toggle" aria-expanded={doneOpen} onClick={() => setDoneOpen((v) => !v)}>
                    <Icon name={doneOpen ? "chevron-down" : "chevron-right"} size={12} strokeWidth={2} />
                    {t.notes.sectionDone(section.notes.length)}
                  </button>
                ) : (
                  <h3 className="notes-section-label">{sectionLabel(section.key, t)}</h3>
                )}
                {(section.key !== "done" || doneOpen) &&
                  section.notes.map((note) => (
                    <NoteItem
                      key={note.id}
                      note={note}
                      me={me}
                      aboutTitle={note.about === null ? null : sessionTitle(note.about)}
                      onOpenAbout={openSession}
                      onUpdate={update}
                      onStartTask={startTask}
                    />
                  ))}
              </section>
            ))
          )}
          {workspace.notes.truncated && <p className="notes-truncated">{t.notes.truncated(workspace.host)}</p>}
        </div>
      </div>
      {me !== null && (
        <div className="notes-foot">
          <div className="notes-col">
            {problem !== null && (
              <Notice
                tone="bad"
                exit={
                  (problem.kind === "post" && problem.failure === "no-name") || (problem.kind === "update" && problem.noName)
                    ? { label: t.notes.chooseName, onClick: props.onOpenCloudSettings }
                    : undefined
                }
              >
                {problem.kind === "post" ? t.notes.postFailed[problem.failure](workspace.host) : problem.text}
              </Notice>
            )}
            <Compose
              key={`${workspace.host}:${workspace.id}`}
              workspace={workspace}
              me={me}
              preset={target.compose}
              presetNonce={target.nonce}
              sessionTitle={sessionTitle}
              onProblem={setProblem}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function sectionLabel(key: Exclude<NoteSectionKey, "done">, t: Messages): string {
  return key === "to-me" ? t.notes.sectionToMe : key === "to-everyone" ? t.notes.sectionToEveryone : key === "from-me" ? t.notes.sectionFromMe : t.notes.sectionOthers;
}

/** 一条留言：谁写给谁 · 多久前；正文；关于哪条会话；动作 */
function NoteItem(props: {
  note: RemoteNote;
  me: string;
  /** about 那条会话在快照里的标题；不在了是 null */
  aboutTitle: string | null;
  onOpenAbout: (sessionId: string, note?: RemoteNote) => void;
  onUpdate: (note: RemoteNote, action: NoteAction) => void;
  onStartTask: (note: RemoteNote) => void;
}) {
  const t = useT();
  const { note, me } = props;
  const [retractArmed, setRetractArmed] = useState(false);
  const from = notePersonName(note.from, me, t);
  const to = note.to === "everyone" ? t.notes.everyone : notePersonName(note.to, me, t);
  const can = (action: NoteAction): boolean => noteActionAllowed(note, me, action);
  // 写给我的（或所有人的）才给「开个任务」：那是我该做的事
  const forMe = note.from.id !== me && (note.to === "everyone" || note.to.id === me);
  return (
    <article className="note" data-state={note.state}>
      <div className="note-head" title={t.time.dateTime(note.at)}>
        <span className="note-who">{t.notes.fromTo(from, to)}</span>
        <span className="note-age">{relativeTime(note.at, t)}</span>
      </div>
      {note.anchor !== undefined &&
        (props.aboutTitle === null || note.about === null ? (
          <p className="note-quote">{t.comments.noteQuote(passagePreview(note.anchor.text))}</p>
        ) : (
          <button type="button" className="note-quote" title={t.comments.jumpTitle} onClick={() => note.about !== null && props.onOpenAbout(note.about, note)}>
            {t.comments.noteQuote(passagePreview(note.anchor.text))}
          </button>
        ))}
      {/* 纯文本：React 按文字插入，pre-wrap 保留换行；不解析 Markdown / HTML，链接不自动抓取 */}
      <p className="note-text">{note.text}</p>
      {(note.about !== null || (note.state === "done" && note.doneBy !== null)) && (
        <div className="note-meta">
          {note.about !== null &&
            (props.aboutTitle === null ? (
              <span className="note-about" data-gone="true">
                <Icon name="message-square-dashed" size={12} strokeWidth={1.8} />
                {t.notes.aboutGone}
              </span>
            ) : (
              <button type="button" className="note-about" onClick={() => note.about !== null && props.onOpenAbout(note.about, note)}>
                <Icon name="message-square" size={12} strokeWidth={1.8} />
                <span className="note-about-title">{t.notes.about(props.aboutTitle)}</span>
              </button>
            ))}
          {note.state === "done" && note.doneBy !== null && note.doneAt !== null && (
            <span className="note-done-by">
              <Icon name="check" size={12} strokeWidth={2} />
              {t.notes.doneBy(notePersonName(note.doneBy, me, t), relativeTime(note.doneAt, t))}
            </span>
          )}
        </div>
      )}
      <div className="note-acts">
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
        {note.state === "open" && forMe && (
          <button type="button" className="pv-btn sm" title={t.notes.startTaskTip} onClick={() => props.onStartTask(note)}>
            <Icon name="plus" size={13} strokeWidth={2} />
            {t.notes.startTask}
          </button>
        )}
        {can("retract") && (
          // 二段式：第一下说清后果（所有人都不再看到；读过的读过了），第二下才撤回；移开就复位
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

/** 写留言：收件人、关于哪条（可去掉）、正文、发送。连不上 / 被拒时草稿留着 */
function Compose(props: {
  workspace: RemoteWorkspace;
  me: string;
  preset: { to: string; about: string | null } | null;
  presetNonce: number;
  sessionTitle: (id: string) => string | null;
  onProblem: (problem: Problem | null) => void;
}) {
  const t = useT();
  const { workspace, me } = props;
  const people = workspace.notes.people.filter((person) => person.id !== me);
  const [to, setTo] = useState<string>(props.preset?.to ?? "everyone");
  const [about, setAbout] = useState<string | null>(props.preset?.about ?? null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const textRef = useRef<HTMLTextAreaElement>(null);
  // 从外面带着预填再进来（「给他留言」）：换收件人与关于哪条，正文留着，光标落进正文
  useEffect(() => {
    if (props.preset === null) return;
    setTo(props.preset.to);
    setAbout(props.preset.about);
    textRef.current?.focus();
  }, [props.presetNonce]);
  // 收件人不在名册里了（被移除）：回到所有人
  const recipient = to === "everyone" ? null : (people.find((person) => person.id === to) ?? null);
  const effectiveTo = recipient === null ? "everyone" : recipient.id;
  const problem = noteTextProblem(text);
  const over = [...text.trim()].length - NOTE_TEXT_MAX;
  const aboutTitle = about === null ? null : props.sessionTitle(about);
  const send = (): void => {
    if (problem !== null || sending) return;
    setSending(true);
    props.onProblem(null);
    void api.remote
      .postNote({ host: workspace.host, workspaceId: workspace.id, to: effectiveTo, text: text.trim(), about: aboutTitle === null ? null : about })
      .then((result) => {
        if (result.ok) {
          setText("");
          setAbout(null);
        } else props.onProblem({ kind: "post", failure: result.failure });
      })
      .catch(() => props.onProblem({ kind: "post", failure: "offline" }))
      .finally(() => setSending(false));
  };
  return (
    <div className="notes-compose">
      <div className="notes-compose-row">
        <span className="notes-compose-label">{t.notes.composeTo}</span>
        <Menu
          items={[
            { id: "everyone", label: t.notes.everyone, checked: effectiveTo === "everyone", onSelect: () => setTo("everyone") },
            ...people.map((person) => ({ id: person.id, label: person.name, checked: effectiveTo === person.id, onSelect: () => setTo(person.id) })),
          ]}
          panelMinWidth={160}
          panelMaxWidth={280}
          trigger={({ open, toggle }) => (
            <SelectButton open={open} onClick={toggle}>
              {recipient === null ? t.notes.everyone : recipient.name}
            </SelectButton>
          )}
        />
        {aboutTitle !== null && (
          <span className="notes-compose-about">
            <Icon name="message-square" size={12} strokeWidth={1.8} />
            <span className="note-about-title">{t.notes.composeAbout(aboutTitle)}</span>
            <button type="button" className="notes-compose-about-clear" title={t.notes.composeAboutClear} aria-label={t.notes.composeAboutClear} onClick={() => setAbout(null)}>
              <Icon name="x" size={12} strokeWidth={2} />
            </button>
          </span>
        )}
      </div>
      <textarea
        ref={textRef}
        className="pv-input notes-compose-text"
        value={text}
        rows={2}
        placeholder={t.notes.composePlaceholder}
        aria-invalid={problem === "too-long" || problem === "bad-char" || undefined}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (isFieldSubmitKey(event, "mod-enter")) {
            event.preventDefault();
            send();
          }
        }}
      />
      <div className="notes-compose-row">
        <span className="notes-compose-visibility">
          <Icon name="eye" size={12} strokeWidth={1.8} />
          {t.notes.composeVisibility(workspace.host)}
        </span>
        {problem === "too-long" && <span className="notes-compose-bad">{t.notes.tooLong(over)}</span>}
        {problem === "bad-char" && <span className="notes-compose-bad">{t.notes.badChar}</span>}
        <button type="button" className="pv-btn sm accent" disabled={problem !== null || sending} onClick={send}>
          {sending ? t.notes.sending : t.notes.send}
        </button>
      </div>
    </div>
  );
}
